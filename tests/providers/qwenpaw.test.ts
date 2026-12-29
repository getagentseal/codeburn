import { chmod, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { aggregateAudit } from '../../src/audit-report.js'
import {
  calculateCost,
  findUnpricedModels,
  isExpectedFreeModel,
  loadPricing,
  pricingModelAt,
  recordedCostFallback,
  resolveCanonicalModelId,
  setModelAliases,
  setPriceOverrides,
} from '../../src/models.js'
import { clearSessionCache, parseAllSessions } from '../../src/parser.js'
import { allProviderNames } from '../../src/providers/index.js'
import {
  createQwenPawProvider,
  qwenpaw,
  reanchorQwenPawTurns,
  resolveQwenPawUsagePaths,
} from '../../src/providers/qwenpaw.js'
import type { ParsedProviderCall, SessionSource } from '../../src/providers/types.js'
import { PROVIDER_PARSE_VERSIONS, type CachedTurn } from '../../src/session-cache.js'
import { partsOf, priceFor } from '../../src/session-why.js'
import { buildPeriodData } from '../../src/usage-aggregator.js'
import { setWslHomes } from '../../src/wsl.js'

async function collectCalls(
  provider: ReturnType<typeof createQwenPawProvider>,
  source: SessionSource,
  seenKeys = new Set<string>(),
): Promise<ParsedProviderCall[]> {
  const calls: ParsedProviderCall[] = []
  for await (const call of provider.createSessionParser(source, seenKeys).parse()) {
    calls.push(call)
  }
  return calls
}

describe('qwenpaw provider - identity', () => {
  it('registers under its own provider name distinct from qwen with a parse version', () => {
    expect(qwenpaw.name).toBe('qwenpaw')
    expect(qwenpaw.displayName).toBe('QwenPaw')
    expect(allProviderNames()).toContain('qwenpaw')
    expect(allProviderNames()).toContain('qwen')
    expect(PROVIDER_PARSE_VERSIONS['qwenpaw']).toBeTruthy()
  })

  it('normalizes model display names and passes tool names through', () => {
    expect(qwenpaw.modelDisplayName('gpt-5.4-mini')).toBe('GPT-5.4 Mini')
    expect(qwenpaw.modelDisplayName('anthropic/claude-sonnet-4-6')).toBe('Sonnet 4.6')
    expect(qwenpaw.modelDisplayName('Qwen/Qwen3.5-122B-A10B')).toBe('Qwen3.5-122B-A10B')
    expect(qwenpaw.toolDisplayName('custom_tool')).toBe('custom_tool')
  })
})

describe('qwenpaw provider - path resolution & probeRoots', () => {
  afterEach(() => {
    setWslHomes(undefined)
  })

  it('defaults to both ~/.qwenpaw and ~/.copaw token_usage.json', async () => {
    const expected = [
      resolve(join(homedir(), '.qwenpaw'), 'token_usage.json'),
      resolve(join(homedir(), '.copaw'), 'token_usage.json'),
    ]
    expect(resolveQwenPawUsagePaths()).toEqual(expected)
    expect(await qwenpaw.probeRoots?.()).toEqual(
      expected.map(path => ({ path, label: 'token usage' })),
    )
  })

  it('honors QWENPAW_WORKING_DIR over COPAW_WORKING_DIR and defaults', async () => {
    process.env['COPAW_WORKING_DIR'] = '/tmp/legacy-copaw'
    expect(resolveQwenPawUsagePaths()).toEqual([resolve('/tmp/legacy-copaw', 'token_usage.json')])

    // Whitespace-only primary override falls through to COPAW_WORKING_DIR.
    process.env['QWENPAW_WORKING_DIR'] = '   '
    expect(resolveQwenPawUsagePaths()).toEqual([resolve('/tmp/legacy-copaw', 'token_usage.json')])

    process.env['QWENPAW_WORKING_DIR'] = '/tmp/custom-qwenpaw'
    expect(resolveQwenPawUsagePaths()).toEqual([resolve('/tmp/custom-qwenpaw', 'token_usage.json')])
    expect(await qwenpaw.probeRoots?.()).toEqual([
      { path: resolve('/tmp/custom-qwenpaw', 'token_usage.json'), label: 'token usage' },
    ])
  })

  it('expands leading tilde on working dir and usage file overrides', () => {
    process.env['QWENPAW_WORKING_DIR'] = '~/my-qwenpaw'
    expect(resolveQwenPawUsagePaths()).toEqual([
      resolve(join(homedir(), 'my-qwenpaw'), 'token_usage.json'),
    ])

    delete process.env['QWENPAW_WORKING_DIR']
    process.env['QWENPAW_TOKEN_USAGE_FILE'] = '~/shared-qwenpaw.json'
    expect(resolveQwenPawUsagePaths()).toEqual([
      resolve(join(homedir(), 'shared-qwenpaw.json')),
    ])
  })

  it('supports relative and absolute QWENPAW_TOKEN_USAGE_FILE with deduplication', async () => {
    process.env['QWENPAW_TOKEN_USAGE_FILE'] = 'nested/usage.json'
    expect(resolveQwenPawUsagePaths()).toEqual([
      resolve(join(homedir(), '.qwenpaw'), 'nested/usage.json'),
      resolve(join(homedir(), '.copaw'), 'nested/usage.json'),
    ])

    const absUsage = resolve('/tmp/shared-qwenpaw-usage.json')
    process.env['QWENPAW_TOKEN_USAGE_FILE'] = absUsage
    expect(resolveQwenPawUsagePaths()).toEqual([absUsage])
    expect(await qwenpaw.probeRoots?.()).toEqual([{ path: absUsage, label: 'token usage' }])
  })

  it('includes WSL homes when no working-dir override is set', async () => {
    setWslHomes(['/tmp/fake-wsl/home/alice'])
    const expected = [
      resolve(join(homedir(), '.qwenpaw'), 'token_usage.json'),
      resolve(join(homedir(), '.copaw'), 'token_usage.json'),
      resolve('/tmp/fake-wsl/home/alice/.qwenpaw', 'token_usage.json'),
      resolve('/tmp/fake-wsl/home/alice/.copaw', 'token_usage.json'),
    ]
    expect(resolveQwenPawUsagePaths()).toEqual(expected)
    expect(await qwenpaw.probeRoots?.()).toEqual(
      expected.map(path => ({ path, label: 'token usage' })),
    )

    // Explicit override suppresses WSL probing.
    process.env['QWENPAW_WORKING_DIR'] = '/tmp/explicit-dir'
    expect(resolveQwenPawUsagePaths()).toEqual([resolve('/tmp/explicit-dir', 'token_usage.json')])
  })
})

describe('qwenpaw provider - discovery & parsing', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'qwenpaw-test-'))
    await loadPricing()
  })

  afterEach(async () => {
    setWslHomes(undefined)
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('discovers only existing token_usage.json files across default roots and empty overrideDir', async () => {
    const fakeHome = join(tmpDir, 'home')
    const qwenpawDir = join(fakeHome, '.qwenpaw')
    const copawDir = join(fakeHome, '.copaw')
    await mkdir(qwenpawDir, { recursive: true })
    await mkdir(copawDir, { recursive: true })
    // ~/.qwenpaw exists (e.g. only nm-bridge.json) without token_usage.json;
    // ~/.copaw holds the active token_usage.json.
    await writeFile(join(qwenpawDir, 'nm-bridge.json'), '{}')
    await writeFile(join(copawDir, 'token_usage.json'), '{}')

    process.env['HOME'] = fakeHome
    process.env['USERPROFILE'] = fakeHome

    const expected = [
      {
        path: resolve(copawDir, 'token_usage.json'),
        project: 'QwenPaw',
        provider: 'qwenpaw',
      },
    ]
    expect(await qwenpaw.discoverSessions()).toEqual(expected)
    expect(await createQwenPawProvider('   ').discoverSessions()).toEqual(expected)
  })

  it('discovers nested and absolute QWENPAW_TOKEN_USAGE_FILE overrides and deduplicates symlinks', async () => {
    const fakeHome = join(tmpDir, 'home')
    const qwenpawDir = join(fakeHome, '.qwenpaw')
    const copawDir = join(fakeHome, '.copaw')
    await mkdir(join(qwenpawDir, 'nested'), { recursive: true })
    await mkdir(copawDir, { recursive: true })

    // Symlink ~/.qwenpaw/token_usage.json -> ~/.copaw/token_usage.json must discover only once.
    const realFile = join(copawDir, 'token_usage.json')
    await writeFile(realFile, '{}')
    await symlink(realFile, join(qwenpawDir, 'token_usage.json'))

    process.env['HOME'] = fakeHome
    process.env['USERPROFILE'] = fakeHome

    const symlinkSources = await qwenpaw.discoverSessions()
    expect(symlinkSources).toHaveLength(1)

    // Nested relative filename override.
    const nestedFile = join(qwenpawDir, 'nested', 'custom.json')
    await writeFile(nestedFile, '{}')
    process.env['QWENPAW_TOKEN_USAGE_FILE'] = 'nested/custom.json'
    expect(await qwenpaw.discoverSessions()).toEqual([
      { path: resolve(nestedFile), project: 'QwenPaw', provider: 'qwenpaw' },
    ])

    // Absolute filename override.
    const absFile = join(tmpDir, 'standalone.json')
    await writeFile(absFile, '{}')
    process.env['QWENPAW_TOKEN_USAGE_FILE'] = absFile
    expect(await qwenpaw.discoverSessions()).toEqual([
      { path: resolve(absFile), project: 'QwenPaw', provider: 'qwenpaw' },
    ])
  })

  it('parses current unit-separator rows with cache-inclusive OpenAI/DeepSeek normalization', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-12-29': {
        'default\u001fdeepseek\u001fdeepseek-chat': {
          provider_id: 'deepseek',
          model_name: 'deepseek-chat',
          prompt_tokens: 3128,
          completion_tokens: 2,
          cache_read_tokens: 1408,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 3128,
          cache_observed_calls: 2,
          call_count: 2,
          agent_id: 'default',
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const sources = await provider.discoverSessions()
    expect(sources).toHaveLength(1)

    const calls = await collectCalls(provider, sources[0]!)
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.provider).toBe('qwenpaw')
    expect(call.model).toBe('deepseek-chat')
    expect(call.inputTokens).toBe(1720)
    expect(call.outputTokens).toBe(2)
    expect(call.cacheReadInputTokens).toBe(1408)
    expect(call.cachedInputTokens).toBe(1408)
    expect(call.cacheCreationInputTokens).toBe(0)
    expect(call.requestCount).toBe(2)
    expect(call.costIsEstimated).toBe(true)
    expect(call.costUSD).toBeCloseTo(
      calculateCost('deepseek-chat', 1720, 2, 0, 1408, 0, 'standard', 0, 'qwenpaw', false, 1564),
      10,
    )
    expect(call.costUSD).toBeGreaterThan(0)
    expect(call.route).toBeUndefined()
    expect(call.project).toBe('QwenPaw')
    expect(call.sessionId).toBe('2026-12-29:default')
    expect(call.deduplicationKey).toMatch(/^qwenpaw:[0-9a-f]{12}:2026-12-29:default:v2:deepseek:deepseek-chat$/)
  })

  it('preserves Anthropic cache-separate prompt_tokens including mixed observed/unobserved buckets', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-11-10': {
        'research\u001fanthropic\u001fclaude-sonnet-4-6': {
          provider_id: 'anthropic',
          model_name: 'claude-sonnet-4-6',
          prompt_tokens: 15000,
          completion_tokens: 4200,
          cache_read_tokens: 90000,
          cache_write_tokens: 12000,
          cache_eligible_input_tokens: 117000,
          cache_observed_calls: 6,
          call_count: 6,
          agent_id: 'research',
        },
        // Mixed Anthropic bucket: 1 observed call (1000 prompt + 2000 cache_read -> 3000 eligible)
        // + 1 unobserved call (5000 prompt -> 0 eligible) gives prompt_tokens=6000 >= cache_eligible=3000.
        // Because provider_id is the exact built-in 'anthropic' slug and observed < calls, prompt_tokens stays uncached-only.
        'mixed\u001fanthropic\u001fclaude-sonnet-4-6': {
          provider_id: 'anthropic',
          model_name: 'claude-sonnet-4-6',
          prompt_tokens: 6000,
          completion_tokens: 2000,
          cache_read_tokens: 2000,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 3000,
          cache_observed_calls: 1,
          call_count: 2,
          agent_id: 'mixed',
        },
        // Custom OpenAI-compatible proxy whose provider_id happens to contain "anthropic":
        // every call observed cache and cache_eligible_input_tokens <= prompt_tokens, so
        // prompt_tokens includes cache_read_tokens (uncached = 1000 - 400 = 600).
        'proxy\u001fanthropic-proxy\u001fclaude-sonnet-4-6': {
          provider_id: 'anthropic-proxy',
          model_name: 'claude-sonnet-4-6',
          prompt_tokens: 1000,
          completion_tokens: 200,
          cache_read_tokens: 400,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 1000,
          cache_observed_calls: 1,
          call_count: 1,
          agent_id: 'proxy',
        },
        'fallback\u001fanthropic\u001fclaude-sonnet-4-6': {
          provider_id: 'anthropic',
          model_name: 'claude-sonnet-4-6',
          prompt_tokens: 5000,
          completion_tokens: 1000,
          cache_read_tokens: 20000,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 0,
          call_count: 1,
          agent_id: 'fallback',
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const calls = await collectCalls(provider, source!)
    expect(calls).toHaveLength(4)

    const mixed = calls.find(c => c.sessionId === '2026-11-10:mixed')!
    expect(mixed.inputTokens).toBe(6000)
    expect(mixed.cacheReadInputTokens).toBe(2000)
    expect(mixed.requestCount).toBe(2)

    const proxy = calls.find(c => c.sessionId === '2026-11-10:proxy')!
    expect(proxy.inputTokens).toBe(600)
    expect(proxy.cacheReadInputTokens).toBe(400)
    expect(proxy.requestCount).toBeUndefined()

    const fallback = calls.find(c => c.sessionId === '2026-11-10:fallback')!
    expect(fallback.inputTokens).toBe(5000)
    expect(fallback.cacheReadInputTokens).toBe(20000)
    expect(fallback.requestCount).toBeUndefined()
    expect(fallback.project).toBe('QwenPaw (fallback)')

    const research = calls.find(c => c.sessionId === '2026-11-10:research')!
    expect(research.inputTokens).toBe(15000)
    expect(research.outputTokens).toBe(4200)
    expect(research.cacheReadInputTokens).toBe(90000)
    expect(research.cacheCreationInputTokens).toBe(12000)
    expect(research.requestCount).toBe(6)
    expect(research.project).toBe('QwenPaw (research)')
    expect(research.costUSD).toBeCloseTo(
      calculateCost('claude-sonnet-4-6', 15000, 4200, 12000, 90000, 0, 'standard', 0, 'qwenpaw', false, 117000 / 6),
      10,
    )
  })

  it('handles built-in MiniMax AnthropicChatModel slugs while respecting full-observation OpenAI proxies', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-12-29': {
        // Built-in minimax-cn with full Anthropic observation (cache_eligible = 1200 + 8000 + 3000 = 12200)
        'default\u001fminimax-cn\u001fMiniMax-M2.5': {
          provider_id: 'minimax-cn',
          model_name: 'MiniMax-M2.5',
          prompt_tokens: 1200,
          completion_tokens: 42,
          cache_read_tokens: 8000,
          cache_write_tokens: 3000,
          cache_eligible_input_tokens: 12200,
          cache_observed_calls: 1,
          call_count: 1,
          agent_id: 'default',
        },
        // Built-in minimax-cn with partial observation (1 observed + 1 unobserved):
        // cache_eligible <= prompt_tokens, so built-in slug fallback keeps prompt_tokens uncached-only.
        'partial-cn\u001fminimax-cn\u001fMiniMax-M2.5': {
          provider_id: 'minimax-cn',
          model_name: 'MiniMax-M2.5',
          prompt_tokens: 6000,
          completion_tokens: 500,
          cache_read_tokens: 2000,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 3000,
          cache_observed_calls: 1,
          call_count: 2,
          agent_id: 'partial-cn',
        },
        // Built-in minimax (international) legacy/unobserved row missing cache_eligible_input_tokens
        'partial-intl\u001fminimax\u001fMiniMax-M2.5': {
          provider_id: 'minimax',
          model_name: 'MiniMax-M2.5',
          prompt_tokens: 4000,
          completion_tokens: 300,
          cache_read_tokens: 1500,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 0,
          call_count: 1,
          agent_id: 'partial-intl',
        },
        // User overrides minimax-cn through an OpenAI-compatible wire proxy:
        // every call observed cache and cache_eligible <= prompt_tokens, so cache-inclusive subtraction wins.
        'openai-override\u001fminimax-cn\u001fMiniMax-M2.5': {
          provider_id: 'minimax-cn',
          model_name: 'MiniMax-M2.5',
          prompt_tokens: 5000,
          completion_tokens: 400,
          cache_read_tokens: 2000,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 5000,
          cache_observed_calls: 2,
          call_count: 2,
          agent_id: 'openai-override',
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const calls = await collectCalls(provider, source!)
    expect(calls).toHaveLength(4)

    const fullCn = calls.find(c => c.sessionId === '2026-12-29:default')!
    expect(fullCn.inputTokens).toBe(1200)
    expect(fullCn.cacheReadInputTokens).toBe(8000)
    expect(fullCn.cacheCreationInputTokens).toBe(3000)

    const partialCn = calls.find(c => c.sessionId === '2026-12-29:partial-cn')!
    expect(partialCn.inputTokens).toBe(6000)
    expect(partialCn.cacheReadInputTokens).toBe(2000)

    const partialIntl = calls.find(c => c.sessionId === '2026-12-29:partial-intl')!
    expect(partialIntl.inputTokens).toBe(4000)
    expect(partialIntl.cacheReadInputTokens).toBe(1500)

    const openaiOverride = calls.find(c => c.sessionId === '2026-12-29:openai-override')!
    expect(openaiOverride.inputTokens).toBe(3000)
    expect(openaiOverride.cacheReadInputTokens).toBe(2000)
  })

  it('prices local non-API runners under qwenpaw-local/ at $0 while passing Ollama :cloud through', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-12-29': {
        'default\u001follama\u001fdeepseek-r1': {
          provider_id: 'ollama',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'default',
        },
        'W7hcbf\u001flmstudio\u001fqwen3-32b': {
          provider_id: 'lmstudio',
          model_name: 'qwen3-32b',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'W7hcbf',
        },
        'local1\u001fqwenpaw-local\u001fqwen3-8b': {
          provider_id: 'qwenpaw-local',
          model_name: 'qwen3-8b',
          prompt_tokens: 10000,
          completion_tokens: 1000,
          call_count: 1,
          agent_id: 'local1',
        },
        'local2\u001fcopaw-local\u001fdeepseek-r1': {
          provider_id: 'copaw-local',
          model_name: 'deepseek-r1',
          prompt_tokens: 10000,
          completion_tokens: 1000,
          call_count: 1,
          agent_id: 'local2',
        },
        // Already-prefixed runner id must not be double-prefixed.
        '\u001follama\u001follama/deepseek-r1': {
          provider_id: 'ollama',
          model_name: 'ollama/deepseek-r1',
          prompt_tokens: 5000,
          completion_tokens: 500,
          call_count: 1,
          agent_id: '',
        },
        // Explicit Ollama Cloud `:cloud` tag stays unwrapped and prices per models.ts `:cloud` rules.
        'cloud\u001follama\u001fdeepseek-v4-pro:cloud': {
          provider_id: 'ollama',
          model_name: 'deepseek-v4-pro:cloud',
          prompt_tokens: 100000,
          completion_tokens: 10000,
          call_count: 1,
          agent_id: 'cloud',
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const calls = await collectCalls(provider, source!)
    expect(calls).toHaveLength(6)

    const cloudCall = calls.find(c => c.sessionId === '2026-12-29:cloud')!
    expect(cloudCall.model).toBe('deepseek-v4-pro:cloud')
    expect(cloudCall.costUSD).toBeGreaterThan(0)

    const localCalls = calls.filter(c => c.sessionId !== '2026-12-29:cloud')
    const expectedLocalModels = [
      'qwenpaw-local/ollama/deepseek-r1',
      'qwenpaw-local/lmstudio/qwen3-32b',
      'qwenpaw-local/qwen3-8b',
      'qwenpaw-local/deepseek-r1',
    ]
    for (const call of localCalls) {
      expect(expectedLocalModels).toContain(call.model)
      expect(call.costUSD).toBe(0)
      expect(isExpectedFreeModel(call.model, 'qwenpaw')).toBe(true)
      // Without QwenPaw provenance, another provider using the same literal id
      // is never silently treated as expected-free local inference.
      expect(isExpectedFreeModel(call.model, 'opencode')).toBe(false)
      expect(isExpectedFreeModel(call.model)).toBe(false)
      // Display and canonical names keep the qwenpaw-local/ prefix for QwenPaw
      // so local $0 rows never merge with cloud models or trigger unpriced warnings.
      const display = provider.modelDisplayName(call.model)
      expect(display).toBe(call.model)
      expect(resolveCanonicalModelId(call.model, 'qwenpaw')).toBe(call.model)
      expect(isExpectedFreeModel(display, 'qwenpaw')).toBe(true)
      expect(findUnpricedModels([{ model: display, calls: 1, cost: 0, tokens: call.inputTokens + call.outputTokens, provider: 'qwenpaw' }])).toEqual([])
    }

    // Background empty-agent row groups under QwenPaw while custom workspace groups under QwenPaw (W7hcbf).
    const bg = calls.find(c => c.sessionId === '2026-12-29')!
    expect(bg.model).toBe('qwenpaw-local/ollama/deepseek-r1')
    expect(bg.project).toBe('QwenPaw')
    const ws = calls.find(c => c.sessionId === '2026-12-29:W7hcbf')!
    expect(ws.model).toBe('qwenpaw-local/lmstudio/qwen3-32b')
    expect(ws.project).toBe('QwenPaw (W7hcbf)')
  })

  it('prices daily aggregate buckets by average per-request prompt size instead of tripping long-context tiers', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-09-10': {
        // 10 calls x 50k input = 500k total (avg 50k < 200k tier -> base rate $1.00, not $2.00)
        'base\u001fxai\u001fgrok-4.6': {
          provider_id: 'xai',
          model_name: 'grok-4.6',
          prompt_tokens: 500_000,
          completion_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 500_000,
          call_count: 10,
          agent_id: 'base',
        },
        // 2 calls x 250k input = 500k total (avg 250k > 200k tier -> long-context rate $2.00)
        'long\u001fxai\u001fgrok-4.6': {
          provider_id: 'xai',
          model_name: 'grok-4.6',
          prompt_tokens: 500_000,
          completion_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 500_000,
          call_count: 2,
          agent_id: 'long',
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const calls = await collectCalls(provider, source!)
    const baseCall = calls.find(c => c.sessionId === '2026-09-10:base')!
    const longCall = calls.find(c => c.sessionId === '2026-09-10:long')!

    expect(baseCall.costUSD).toBeCloseTo(1.0, 6)
    expect(longCall.costUSD).toBeCloseTo(2.0, 6)
  })

  it('keeps legacy colon rows and v2 empty-agent rows distinct on the same day, with key fallbacks', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-08-14': {
        'dashscope:qwen3.5-plus': {
          provider_id: 'dashscope',
          model_name: 'qwen3.5-plus',
          prompt_tokens: 10000,
          completion_tokens: 1000,
          call_count: 4,
        },
        '\u001fdashscope\u001fqwen3.5-plus': {
          provider_id: 'dashscope',
          model_name: 'qwen3.5-plus',
          prompt_tokens: 20000,
          completion_tokens: 2000,
          call_count: 5,
          agent_id: '',
        },
        'openrouter:anthropic/claude-sonnet-4-6': {
          prompt_tokens: 4000,
          completion_tokens: 500,
          call_count: 2,
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const calls = await collectCalls(provider, source!)
    expect(calls).toHaveLength(3)

    const legacy = calls.find(c => c.deduplicationKey.endsWith(':2026-08-14:legacy:dashscope:qwen3.5-plus'))
    const v2 = calls.find(c => c.deduplicationKey.endsWith(':2026-08-14:v2:dashscope:qwen3.5-plus'))
    const routed = calls.find(c => c.model === 'anthropic/claude-sonnet-4-6')

    expect(legacy?.inputTokens).toBe(10000)
    expect(legacy?.requestCount).toBe(4)
    expect(v2?.inputTokens).toBe(20000)
    expect(v2?.requestCount).toBe(5)
    expect(routed?.route).toBe('openrouter')
    expect(routed?.requestCount).toBe(2)
  })

  it('deduplicates repeated parses of the same file via seenKeys', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-08-14': {
        'dashscope:qwen3.5-plus': {
          provider_id: 'dashscope',
          model_name: 'qwen3.5-plus',
          prompt_tokens: 5000,
          completion_tokens: 300,
          call_count: 2,
        },
      },
    }))

    const provider = createQwenPawProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const seen = new Set<string>()
    expect(await collectCalls(provider, source!, seen)).toHaveLength(1)
    expect(await collectCalls(provider, source!, seen)).toHaveLength(0)
  })

  it('stamps local noon so day keys survive extreme timezones and rejects invalid dates', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-06-15': {
        'openai:gpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 1000,
          completion_tokens: 100,
          call_count: 1,
        },
      },
      '2026-02-31': {
        'openai:gpt-5.4-mini': { prompt_tokens: 1000, completion_tokens: 100, call_count: 1 },
      },
      '1999-12-31': {
        'openai:gpt-5.4-mini': { prompt_tokens: 1000, completion_tokens: 100, call_count: 1 },
      },
      'not-a-date': {
        'openai:gpt-5.4-mini': { prompt_tokens: 1000, completion_tokens: 100, call_count: 1 },
      },
    }))

    const prevTz = process.env.TZ
    process.env.TZ = 'Pacific/Auckland'
    try {
      const provider = createQwenPawProvider(tmpDir)
      const [source] = await provider.discoverSessions()
      const calls = await collectCalls(provider, source!)
      expect(calls).toHaveLength(1)
      const d = new Date(calls[0]!.timestamp)
      expect(d.getFullYear()).toBe(2026)
      expect(d.getMonth()).toBe(5)
      expect(d.getDate()).toBe(15)
      expect(d.getHours()).toBe(12)
    } finally {
      process.env.TZ = prevTz
    }
  })

  it('survives corrupt JSON, non-object files, and malformed or zero-token entries', async () => {
    const usagePath = join(tmpDir, 'token_usage.json')
    const provider = createQwenPawProvider(tmpDir)
    const source: SessionSource = { path: usagePath, project: 'QwenPaw', provider: 'qwenpaw' }

    await writeFile(usagePath, '{not valid json')
    expect(await collectCalls(provider, source)).toEqual([])

    await writeFile(usagePath, '[1, 2, 3]')
    expect(await collectCalls(provider, source)).toEqual([])

    await writeFile(usagePath, JSON.stringify({
      '2026-08-14': {
        'broken-entry': 'not-an-object',
        'zero:model': { provider_id: 'openai', model_name: 'gpt-5.4-mini', prompt_tokens: 0, completion_tokens: 0, call_count: 3 },
        'neg:model': { provider_id: 'openai', model_name: 'gpt-5.4-mini', prompt_tokens: -50, completion_tokens: -10, call_count: -1 },
        ':': { provider_id: '', model_name: '', prompt_tokens: 500, completion_tokens: 50, call_count: 1 },
      },
    }))
    expect(await collectCalls(provider, source)).toEqual([])
  })
})

describe('qwenpaw provider - end-to-end parseAllSessions', () => {
  let workDir: string
  let cacheDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'qwenpaw-e2e-work-'))
    cacheDir = await mkdtemp(join(tmpdir(), 'qwenpaw-e2e-cache-'))
    process.env['QWENPAW_WORKING_DIR'] = workDir
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    clearSessionCache()
  })

  afterEach(async () => {
    clearSessionCache()
    await rm(workDir, { recursive: true, force: true })
    await rm(cacheDir, { recursive: true, force: true })
  })

  it('slices multi-day token_usage.json by dateRange and preserves requestCount across cache', async () => {
    await writeFile(join(workDir, 'token_usage.json'), JSON.stringify({
      '2026-06-01': {
        'default\u001fdeepseek\u001fdeepseek-chat': {
          provider_id: 'deepseek',
          model_name: 'deepseek-chat',
          prompt_tokens: 3128,
          completion_tokens: 2,
          cache_read_tokens: 1408,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 3128,
          cache_observed_calls: 2,
          call_count: 2,
          agent_id: 'default',
        },
      },
      '2026-06-10': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 100000,
          completion_tokens: 10000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 100000,
          cache_observed_calls: 5,
          call_count: 5,
          agent_id: 'default',
        },
      },
    }))

    const range = {
      start: new Date('2026-06-09T00:00:00.000Z'),
      end: new Date('2026-06-11T23:59:59.999Z'),
    }

    const first = await parseAllSessions(range, 'qwenpaw')
    expect(first).toHaveLength(1)
    expect(first[0]!.totalApiCalls).toBe(5)
    expect(first[0]!.totalCostUSD).toBeGreaterThan(0)

    clearSessionCache()
    const second = await parseAllSessions(range, 'qwenpaw')
    expect(second).toHaveLength(1)
    expect(second[0]!.totalApiCalls).toBe(5)
    expect(second[0]!.totalCostUSD).toBeCloseTo(first[0]!.totalCostUSD, 10)
  })

  it('keeps both ledgers on overlapping (day, agent, provider, model) rows across cold and warm-cache updates', async () => {
    delete process.env['QWENPAW_WORKING_DIR']
    const fakeHome = join(workDir, 'home')
    const qwenpawDir = join(fakeHome, '.qwenpaw')
    const copawDir = join(fakeHome, '.copaw')
    await mkdir(qwenpawDir, { recursive: true })
    await mkdir(copawDir, { recursive: true })
    process.env['HOME'] = fakeHome
    process.env['USERPROFILE'] = fakeHome

    await writeFile(join(qwenpawDir, 'token_usage.json'), JSON.stringify({
      '2026-06-10': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 1000,
          completion_tokens: 100,
          call_count: 2,
          agent_id: 'default',
        },
      },
    }))
    const copawPath = join(copawDir, 'token_usage.json')
    await writeFile(copawPath, JSON.stringify({
      '2026-06-10': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 9000,
          completion_tokens: 900,
          call_count: 5,
          agent_id: 'default',
        },
      },
    }))

    const range = {
      start: new Date('2026-06-09T00:00:00.000Z'),
      end: new Date('2026-06-11T23:59:59.999Z'),
    }

    const initial = await parseAllSessions(range, 'qwenpaw')
    const sumInput = (projects: typeof initial): number =>
      projects
        .flatMap(p => p.sessions)
        .flatMap(s => s.turns)
        .flatMap(t => t.assistantCalls)
        .reduce((n, c) => n + c.usage.inputTokens, 0)

    expect(initial).toHaveLength(1)
    expect(initial[0]!.totalApiCalls).toBe(7)
    expect(sumInput(initial)).toBe(10000)

    // Mutate only ~/.copaw/token_usage.json while ~/.qwenpaw/token_usage.json stays warm-cached.
    await writeFile(copawPath, JSON.stringify({
      '2026-06-10': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 12000,
          completion_tokens: 1200,
          call_count: 6,
          agent_id: 'default',
        },
      },
    }))
    const bump = new Date(Date.now() + 5000)
    await utimes(copawPath, bump, bump)

    clearSessionCache()
    const updated = await parseAllSessions(range, 'qwenpaw')
    expect(updated).toHaveLength(1)
    expect(updated[0]!.totalApiCalls).toBe(8)
    expect(sumInput(updated)).toBe(13000)
  })

  it('prices tiered aggregate buckets at the per-call average on both cold parse and warm-cache reads', async () => {
    await writeFile(join(workDir, 'token_usage.json'), JSON.stringify({
      '2026-06-10': {
        'default\u001fxai\u001fgrok-4.6': {
          provider_id: 'xai',
          model_name: 'grok-4.6',
          prompt_tokens: 500_000,
          completion_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 500_000,
          call_count: 10,
          agent_id: 'default',
        },
      },
    }))

    const range = {
      start: new Date('2026-06-09T00:00:00.000Z'),
      end: new Date('2026-06-11T23:59:59.999Z'),
    }

    const cold = await parseAllSessions(range, 'qwenpaw')
    expect(cold).toHaveLength(1)
    expect(cold[0]!.totalApiCalls).toBe(10)
    expect(cold[0]!.totalCostUSD).toBeCloseTo(1.0, 6)

    clearSessionCache()
    const warm = await parseAllSessions(range, 'qwenpaw')
    expect(warm).toHaveLength(1)
    expect(warm[0]!.totalApiCalls).toBe(10)
    expect(warm[0]!.totalCostUSD).toBeCloseTo(1.0, 6)

    // Audit report and session-why breakdown must match attributed base-tier cost ($1.00, not $2.00).
    const auditRows = await aggregateAudit(warm)
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]!.attributedCostUSD).toBeCloseTo(1.0, 6)
    expect(auditRows[0]!.cost.recomputedTotalUSD).toBeCloseTo(1.0, 6)
    const apiCall = warm[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!
    expect(priceFor(apiCall, apiCall.usage.inputTokens, 0, 0, 0)).toBeCloseTo(1.0, 6)

    // And a genuine long-context bucket (2 x 250k = 500k) prices at $2.00 across all paths.
    const usagePath = join(workDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-06-10': {
        'default\u001fxai\u001fgrok-4.6': {
          provider_id: 'xai',
          model_name: 'grok-4.6',
          prompt_tokens: 500_000,
          completion_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_eligible_input_tokens: 500_000,
          call_count: 2,
          agent_id: 'default',
        },
      },
    }))
    const bump = new Date(Date.now() + 5000)
    await utimes(usagePath, bump, bump)
    clearSessionCache()
    const longCtx = await parseAllSessions(range, 'qwenpaw')
    expect(longCtx[0]!.totalCostUSD).toBeCloseTo(2.0, 6)
    const longAudit = await aggregateAudit(longCtx)
    expect(longAudit[0]!.cost.recomputedTotalUSD).toBeCloseTo(2.0, 6)
    const longCall = longCtx[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!
    expect(priceFor(longCall, longCall.usage.inputTokens, 0, 0, 0)).toBeCloseTo(2.0, 6)
  })

  it('invalidates both exact and burst in-memory memos when TZ changes in the same process', async () => {
    await writeFile(join(workDir, 'token_usage.json'), JSON.stringify({
      '2026-06-15': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 20000,
          completion_tokens: 2000,
          call_count: 3,
          agent_id: 'default',
        },
      },
    }))

    const prevTz = process.env.TZ
    try {
      // Fixed absolute UTC interval covering 2026-06-15T00:00:00Z .. 2026-06-15T23:59:59.999Z.
      const fixedRange = {
        start: new Date('2026-06-15T00:00:00.000Z'),
        end: new Date('2026-06-15T23:59:59.999Z'),
      }
      process.env.TZ = 'UTC'
      const underUtc = await parseAllSessions(fixedRange, 'qwenpaw')
      expect(underUtc).toHaveLength(1)
      expect(underUtc[0]!.totalApiCalls).toBe(3)

      // Switch to UTC+14 WITHOUT calling clearSessionCache().
      // Local noon on 2026-06-15 in Pacific/Kiritimati is 2026-06-14T22:00:00Z (outside fixedRange).
      process.env.TZ = 'Pacific/Kiritimati'
      const exactAfterTz = await parseAllSessions(fixedRange, 'qwenpaw')
      expect(exactAfterTz).toHaveLength(0)

      // Also verify burst reuse (same start, slightly later end) does not reuse the UTC memo.
      const burstRange = {
        start: fixedRange.start,
        end: new Date(fixedRange.end.getTime() + 1000),
      }
      const burstAfterTz = await parseAllSessions(burstRange, 'qwenpaw')
      expect(burstAfterTz).toHaveLength(0)
    } finally {
      process.env.TZ = prevTz
    }
  })

  it('does not mtime-skip a cold bounded query when token_usage.json mtime precedes local day start', async () => {
    const usagePath = join(workDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-06-15': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 15000,
          completion_tokens: 1500,
          call_count: 4,
          agent_id: 'default',
        },
      },
    }))
    // 2026-06-15T01:00:00Z is 2026-06-14 18:00 in America/Los_Angeles (before June 15 local start).
    const earlyMtime = new Date('2026-06-15T01:00:00.000Z')
    await utimes(usagePath, earlyMtime, earlyMtime)

    const prevTz = process.env.TZ
    try {
      process.env.TZ = 'America/Los_Angeles'
      const june15La = {
        start: new Date(2026, 5, 15, 0, 0, 0, 0),
        end: new Date(2026, 5, 15, 23, 59, 59, 999),
      }

      const cold = await parseAllSessions(june15La, 'qwenpaw')
      expect(cold).toHaveLength(1)
      expect(cold[0]!.totalApiCalls).toBe(4)

      clearSessionCache()
      const warm = await parseAllSessions(june15La, 'qwenpaw')
      expect(warm).toHaveLength(1)
      expect(warm[0]!.totalApiCalls).toBe(4)
    } finally {
      process.env.TZ = prevTz
    }
  })

  it('does not memoize or cache an unreadable (chmod 000) ledger in exact or burst queries once permissions are restored', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return

    const usagePath = join(workDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-06-15': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 12000,
          completion_tokens: 1200,
          call_count: 3,
          agent_id: 'default',
        },
      },
    }))
    const before = await stat(usagePath)
    const range = {
      start: new Date('2026-06-14T00:00:00.000Z'),
      end: new Date('2026-06-16T23:59:59.000Z'),
    }
    const burstRange = {
      start: range.start,
      end: new Date(range.end.getTime() + 1),
    }

    try {
      // Exact repeat without clearSessionCache()
      await chmod(usagePath, 0o000)
      expect(await parseAllSessions(range, 'qwenpaw')).toHaveLength(0)

      await chmod(usagePath, 0o600)
      const afterExact = await stat(usagePath)
      expect(afterExact.mtimeMs).toBe(before.mtimeMs)
      expect(afterExact.size).toBe(before.size)

      const exactRecovered = await parseAllSessions(range, 'qwenpaw')
      expect(exactRecovered).toHaveLength(1)
      expect(exactRecovered[0]!.totalApiCalls).toBe(3)

      // +1ms burst repeat from cold unreadable state without clearSessionCache()
      process.env['CODEBURN_CACHE_DIR'] = join(workDir, 'cache-burst-file')
      clearSessionCache()
      await chmod(usagePath, 0o000)
      expect(await parseAllSessions(range, 'qwenpaw')).toHaveLength(0)

      await chmod(usagePath, 0o600)
      const burstRecovered = await parseAllSessions(burstRange, 'qwenpaw')
      expect(burstRecovered).toHaveLength(1)
      expect(burstRecovered[0]!.totalApiCalls).toBe(3)
    } finally {
      await chmod(usagePath, 0o600).catch(() => {})
    }
  })

  it('recovers without clearing memos when an unreadable parent directory (chmod 000) regains traversal', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return

    const lockedDir = join(workDir, 'locked-qwenpaw')
    await mkdir(lockedDir, { recursive: true })
    process.env['QWENPAW_WORKING_DIR'] = lockedDir

    const usagePath = join(lockedDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-06-15': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 12000,
          completion_tokens: 1200,
          call_count: 3,
          agent_id: 'default',
        },
      },
    }))
    const before = await stat(usagePath)
    const range = {
      start: new Date('2026-06-14T00:00:00.000Z'),
      end: new Date('2026-06-16T23:59:59.000Z'),
    }
    const burstRange = {
      start: range.start,
      end: new Date(range.end.getTime() + 1),
    }

    try {
      // Exact repeat without clearSessionCache()
      await chmod(lockedDir, 0o000)
      expect(await parseAllSessions(range, 'qwenpaw')).toHaveLength(0)

      await chmod(lockedDir, 0o700)
      const afterExact = await stat(usagePath)
      expect(afterExact.mtimeMs).toBe(before.mtimeMs)
      expect(afterExact.size).toBe(before.size)

      const exactRecovered = await parseAllSessions(range, 'qwenpaw')
      expect(exactRecovered).toHaveLength(1)
      expect(exactRecovered[0]!.totalApiCalls).toBe(3)

      // +1ms burst repeat from cold unreadable state without clearSessionCache()
      process.env['CODEBURN_CACHE_DIR'] = join(workDir, 'cache-burst-dir')
      clearSessionCache()
      await chmod(lockedDir, 0o000)
      expect(await parseAllSessions(range, 'qwenpaw')).toHaveLength(0)

      await chmod(lockedDir, 0o700)
      const burstRecovered = await parseAllSessions(burstRange, 'qwenpaw')
      expect(burstRecovered).toHaveLength(1)
      expect(burstRecovered[0]!.totalApiCalls).toBe(3)
    } finally {
      await chmod(lockedDir, 0o700).catch(() => {})
    }
  })

  it('prices historical dated kimi-for-coding buckets identically across source parse, warm cache, audit, and session-why', async () => {
    const usagePath = join(workDir, 'token_usage.json')
    await writeFile(usagePath, JSON.stringify({
      '2026-01-15': {
        'jan\u001fmoonshot\u001fkimi-for-coding': {
          provider_id: 'moonshot',
          model_name: 'kimi-for-coding',
          prompt_tokens: 50_000,
          completion_tokens: 10_000,
          call_count: 1,
          agent_id: 'jan',
        },
      },
      '2026-03-15': {
        'mar\u001fmoonshot\u001fkimi-for-coding': {
          provider_id: 'moonshot',
          model_name: 'kimi-for-coding',
          prompt_tokens: 50_000,
          completion_tokens: 10_000,
          call_count: 1,
          agent_id: 'mar',
        },
      },
    }))

    // 1. Fresh direct source parse
    const provider = createQwenPawProvider(workDir)
    const [source] = await provider.discoverSessions()
    const freshCalls = await collectCalls(provider, source!)
    expect(freshCalls).toHaveLength(2)

    const freshJan = freshCalls.find(c => c.sessionId === '2026-01-15:jan')!
    const freshMar = freshCalls.find(c => c.sessionId === '2026-03-15:mar')!
    const expectedJan = calculateCost(pricingModelAt('kimi-for-coding', freshJan.timestamp), 50_000, 10_000, 0, 0, 0, 'standard', 0, 'qwenpaw')
    const expectedMar = calculateCost(pricingModelAt('kimi-for-coding', freshMar.timestamp), 50_000, 10_000, 0, 0, 0, 'standard', 0, 'qwenpaw')
    const forwardDefault = calculateCost('kimi-for-coding', 50_000, 10_000, 0, 0, 0, 'standard', 0, 'qwenpaw')

    expect(expectedJan).not.toBeCloseTo(forwardDefault, 4)
    expect(expectedMar).not.toBeCloseTo(forwardDefault, 4)
    expect(expectedJan).not.toBeCloseTo(expectedMar, 4)
    expect(freshJan.costUSD).toBeCloseTo(expectedJan, 10)
    expect(freshMar.costUSD).toBeCloseTo(expectedMar, 10)

    // 2. Cold & warm cached parseAllSessions
    const range = {
      start: new Date('2026-01-01T00:00:00.000Z'),
      end: new Date('2026-04-01T00:00:00.000Z'),
    }
    const cold = await parseAllSessions(range, 'qwenpaw')
    clearSessionCache()
    const warm = await parseAllSessions(range, 'qwenpaw')

    for (const projects of [cold, warm]) {
      const allCalls = projects.flatMap(p => p.sessions).flatMap(s => s.turns).flatMap(t => t.assistantCalls)
      expect(allCalls).toHaveLength(2)
      const janCall = allCalls.find(c => c.timestamp.startsWith('2026-01-15'))!
      const marCall = allCalls.find(c => c.timestamp.startsWith('2026-03-15'))!
      expect(janCall.costUSD).toBeCloseTo(expectedJan, 10)
      expect(marCall.costUSD).toBeCloseTo(expectedMar, 10)

      // 3. session-why priceFor & partsOf
      const janParts = partsOf(janCall)
      const marParts = partsOf(marCall)
      expect(janParts.input + janParts.output).toBeCloseTo(expectedJan, 10)
      expect(marParts.input + marParts.output).toBeCloseTo(expectedMar, 10)
      expect(priceFor(janCall, 50_000, 10_000, 0, 0)).toBeCloseTo(expectedJan, 10)
      expect(priceFor(marCall, 50_000, 10_000, 0, 0)).toBeCloseTo(expectedMar, 10)

      // 4. audit-report recomputedTotalUSD matches attributedCostUSD
      const auditRows = await aggregateAudit(projects)
      expect(auditRows).toHaveLength(1)
      expect(auditRows[0]!.attributedCostUSD).toBeCloseTo(expectedJan + expectedMar, 10)
      expect(auditRows[0]!.cost.recomputedTotalUSD).toBeCloseTo(expectedJan + expectedMar, 10)
    }
  })

  it('keeps cached local-date buckets on the same calendar day after a timezone change (UTC -> UTC+14)', async () => {
    await writeFile(join(workDir, 'token_usage.json'), JSON.stringify({
      '2026-06-15': {
        'default\u001fopenai\u001fgpt-5.4-mini': {
          provider_id: 'openai',
          model_name: 'gpt-5.4-mini',
          prompt_tokens: 20000,
          completion_tokens: 2000,
          call_count: 3,
          agent_id: 'default',
        },
      },
    }))

    const prevTz = process.env.TZ
    try {
      // 1. Parse and cache under UTC.
      process.env.TZ = 'UTC'
      const utcRange = {
        start: new Date(2026, 5, 15, 0, 0, 0, 0),
        end: new Date(2026, 5, 15, 23, 59, 59, 999),
      }
      const underUtc = await parseAllSessions(utcRange, 'qwenpaw')
      expect(underUtc).toHaveLength(1)
      expect(underUtc[0]!.totalApiCalls).toBe(3)

      // 2. Switch to UTC+14 (Pacific/Kiritimati) without touching token_usage.json.
      // Previously 2026-06-15T12:00:00.000Z shifted to 2026-06-16 02:00 local time.
      process.env.TZ = 'Pacific/Kiritimati'
      clearSessionCache()

      const june15Local = {
        start: new Date(2026, 5, 15, 0, 0, 0, 0),
        end: new Date(2026, 5, 15, 23, 59, 59, 999),
      }
      const june16Local = {
        start: new Date(2026, 5, 16, 0, 0, 0, 0),
        end: new Date(2026, 5, 16, 23, 59, 59, 999),
      }

      const onJune15 = await parseAllSessions(june15Local, 'qwenpaw')
      expect(onJune15).toHaveLength(1)
      expect(onJune15[0]!.totalApiCalls).toBe(3)
      const onJune16 = await parseAllSessions(june16Local, 'qwenpaw')
      expect(onJune16).toHaveLength(0)

      // Also verify read-only re-anchoring helper directly.
      const staleUtcTurn = {
        timestamp: '2026-06-15T12:00:00.000Z',
        sessionId: '2026-06-15:default',
        userMessage: '',
        calls: [{ timestamp: '2026-06-15T12:00:00.000Z' }],
      } as unknown as CachedTurn
      const reanchored = reanchorQwenPawTurns([staleUtcTurn])
      const localDate = new Date(reanchored[0]!.timestamp)
      expect(localDate.getFullYear()).toBe(2026)
      expect(localDate.getMonth()).toBe(5)
      expect(localDate.getDate()).toBe(15)
      expect(localDate.getHours()).toBe(12)
      expect(reanchored[0]!.calls[0]!.timestamp).toBe(reanchored[0]!.timestamp)
    } finally {
      process.env.TZ = prevTz
    }
  })

  it('separates QwenPaw local-runner rows ($0, 0 unpriced) from cloud rows in the same ledger end-to-end', async () => {
    await writeFile(join(workDir, 'token_usage.json'), JSON.stringify({
      '2026-12-29': {
        'default\u001follama\u001fdeepseek-r1': {
          provider_id: 'ollama',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'default',
        },
        'W7hcbf\u001flmstudio\u001fqwen3-32b': {
          provider_id: 'lmstudio',
          model_name: 'qwen3-32b',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'W7hcbf',
        },
        '\u001follama\u001fdeepseek-r1': {
          provider_id: 'ollama',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: '',
        },
        'default\u001fdeepseek\u001fdeepseek-r1': {
          provider_id: 'deepseek',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'default',
        },
      },
    }))

    const range = {
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2026-12-30T23:59:59.999Z'),
    }

    const expectedCloudCost = calculateCost('deepseek-r1', 25000, 4000, 0, 0, 0, 'standard', 0, 'qwenpaw')
    expect(expectedCloudCost).toBeGreaterThan(0)

    const cold = await parseAllSessions(range, 'qwenpaw')
    clearSessionCache()
    const warm = await parseAllSessions(range, 'qwenpaw')

    for (const projects of [cold, warm]) {
      expect(projects.map(p => p.project).sort()).toEqual(['QwenPaw', 'QwenPaw (W7hcbf)'])
      const period = buildPeriodData('Today', projects)
      expect(period.cost).toBeCloseTo(expectedCloudCost, 10)
      expect(period.calls).toBe(4)
      expect(period.unpricedModels).toEqual([])
      expect(period.pricingCoverage).toBe(1)

      const byName = new Map(period.models.map(m => [m.name, m]))
      expect([...byName.keys()].sort()).toEqual([
        'DeepSeek R1',
        'qwenpaw-local/lmstudio/qwen3-32b',
        'qwenpaw-local/ollama/deepseek-r1',
      ])
      expect(byName.get('DeepSeek R1')!.cost).toBeCloseTo(expectedCloudCost, 10)
      expect(byName.get('DeepSeek R1')!.calls).toBe(1)
      expect(byName.get('qwenpaw-local/ollama/deepseek-r1')!.cost).toBe(0)
      expect(byName.get('qwenpaw-local/ollama/deepseek-r1')!.calls).toBe(2)
      expect(byName.get('qwenpaw-local/lmstudio/qwen3-32b')!.cost).toBe(0)
      expect(byName.get('qwenpaw-local/lmstudio/qwen3-32b')!.calls).toBe(1)
    }
  })

  it('respects explicit priceOverrides and modelAliases on qwenpaw-local models and keeps them in cost coverage', async () => {
    await writeFile(join(workDir, 'token_usage.json'), JSON.stringify({
      '2026-12-29': {
        'default\u001follama\u001fdeepseek-r1': {
          provider_id: 'ollama',
          model_name: 'deepseek-r1',
          prompt_tokens: 16000,
          completion_tokens: 8000,
          call_count: 1,
          agent_id: 'default',
        },
        'default\u001fcustom\u001fzz-unpriced-coverage-probe': {
          provider_id: 'custom',
          model_name: 'zz-unpriced-coverage-probe',
          prompt_tokens: 1000,
          completion_tokens: 100,
          call_count: 1,
          agent_id: 'default',
        },
      },
    }))

    const range = {
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2026-12-30T23:59:59.999Z'),
    }

    try {
      // Baseline: without overrides, qwenpaw-local is expected-free -> only the 1 unpriced call is cost-bearing (coverage = 0).
      const baseline = buildPeriodData('Today', await parseAllSessions(range, 'qwenpaw'))
      expect(baseline.cost).toBe(0)
      expect(isExpectedFreeModel('qwenpaw-local/ollama/deepseek-r1', 'qwenpaw')).toBe(true)
      expect(baseline.pricingCoverage).toBe(0)

      // 1. Exact priceOverride: 16k * $0.10/M + 8k * $0.40/M = $0.0016 + $0.0032 = $0.0048.
      // Because the local model is explicitly priced, isExpectedFreeModel is false and coverage becomes 1/2 = 0.5.
      setPriceOverrides({ 'qwenpaw-local/ollama/deepseek-r1': { input: 0.1, output: 0.4 } })
      clearSessionCache()
      expect(isExpectedFreeModel('qwenpaw-local/ollama/deepseek-r1', 'qwenpaw')).toBe(false)
      const withOverride = buildPeriodData('Today', await parseAllSessions(range, 'qwenpaw'))
      expect(withOverride.cost).toBeCloseTo(0.0048, 10)
      expect(withOverride.pricingCoverage).toBeCloseTo(0.5, 10)

      // 2. modelAlias to a priced model also sets isExpectedFreeModel false and counts in coverage (1/2 = 0.5).
      setPriceOverrides({})
      setModelAliases({ 'qwenpaw-local/ollama/deepseek-r1': 'deepseek-r1' })
      clearSessionCache()
      expect(isExpectedFreeModel('qwenpaw-local/ollama/deepseek-r1', 'qwenpaw')).toBe(false)
      const withAlias = buildPeriodData('Today', await parseAllSessions(range, 'qwenpaw'))
      const expectedAliased = calculateCost('deepseek-r1', 16000, 8000, 0, 0, 0, 'standard', 0, 'qwenpaw')
      expect(withAlias.cost).toBeCloseTo(expectedAliased, 10)
      expect(withAlias.pricingCoverage).toBeCloseTo(0.5, 10)
    } finally {
      setPriceOverrides({})
      setModelAliases({})
    }
  })

  it('leaves ollama/ and lmstudio/ models unaffected for non-QwenPaw providers (recordedCostFallback & isExpectedFreeModel)', () => {
    expect(isExpectedFreeModel('ollama/deepseek-r1')).toBe(false)
    expect(isExpectedFreeModel('lmstudio/custom-model')).toBe(false)
    expect(recordedCostFallback('ollama/deepseek-r1', 0, 0.17)).toBe(0.17)
    expect(recordedCostFallback('lmstudio/custom-model', 0, 0.17)).toBe(0.17)
    expect(resolveCanonicalModelId('ollama/deepseek-r1')).toBe('deepseek-r1')
    expect(qwenpaw.modelDisplayName('ollama/deepseek-r1')).toBe('DeepSeek R1')
  })

  it('keeps OpenClaw deepseek-r1 and ollama/deepseek-r1 rolled up into one model row', async () => {
    const fakeHome = join(workDir, 'openclaw-home')
    const sessionsDir = join(fakeHome, '.openclaw', 'agents', 'main', 'sessions')
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(join(sessionsDir, 'sess-oclaw.jsonl'), [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-oclaw', timestamp: '2026-12-29T10:00:00.000Z', cwd: '/tmp/oclaw' }),
      JSON.stringify({
        type: 'message', id: 'u1', timestamp: '2026-12-29T10:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'compare models' }] },
      }),
      JSON.stringify({
        type: 'message', id: 'a1', timestamp: '2026-12-29T10:00:02.000Z',
        message: {
          role: 'assistant', model: 'deepseek-r1',
          content: [{ type: 'text', text: 'one' }],
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { total: 0.34 } },
        },
      }),
      JSON.stringify({
        type: 'message', id: 'a2', timestamp: '2026-12-29T10:00:04.000Z',
        message: {
          role: 'assistant', model: 'ollama/deepseek-r1',
          content: [{ type: 'text', text: 'two' }],
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { total: 0.17 } },
        },
      }),
    ].join('\n'))

    process.env['HOME'] = fakeHome
    process.env['USERPROFILE'] = fakeHome
    const range = {
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2026-12-30T23:59:59.999Z'),
    }

    const cold = await parseAllSessions(range, 'openclaw')
    clearSessionCache()
    const warm = await parseAllSessions(range, 'openclaw')

    for (const projects of [cold, warm]) {
      const period = buildPeriodData('Today', projects)
      expect(period.models).toHaveLength(1)
      expect(period.models[0]!.name).toBe('DeepSeek R1')
      expect(period.models[0]!.cost).toBeCloseTo(0.51, 10)
      expect(period.models[0]!.calls).toBe(2)
    }
  })
})
