import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  calculateCost,
  getShortModelName,
  getModelCosts,
  isFlatRateModel,
  loadPricing,
  resolveCanonicalModelId,
  setModelAliases,
  setPriceOverrides,
  speedPriceIsEstimated,
} from '../src/models.js'
import { cachedCallToApiCall } from '../src/parser.js'
import type { CachedCall } from '../src/session-cache.js'
import snapshotData from '../src/data/litellm-snapshot.json' with { type: 'json' }
import fallbackData from '../src/data/pricing-fallback.json' with { type: 'json' }

// Every expectation is read from the price files or from pricing the base id
// through the same lookup, so no rate is written down here.

type Speed = 'standard' | 'fast' | 'flex' | 'ultrafast'
const M = 1_000_000

/** Input, output, cache write and cache read cost of 1M tokens each, below any long-context tier. */
function rates(model: string, speed: Speed = 'standard'): number[] {
  return [
    calculateCost(model, M, 0, 0, 0, 0, speed, 0, undefined, false, 0),
    calculateCost(model, 0, M, 0, 0, 0, speed, 0, undefined, false, 0),
    calculateCost(model, 0, 0, M, 0, 0, speed, 0, undefined, false, 0),
    calculateCost(model, 0, 0, 0, M, 0, speed, 0, undefined, false, 0),
  ]
}

function expectSame(actual: number[], expected: number[], label: string): void {
  expect(actual.length, label).toBe(expected.length)
  actual.forEach((v, i) => expect(v, `${label} [${i}]`).toBeCloseTo(expected[i]!, 9))
}

const snapshot = snapshotData as unknown as Record<string, number[]>
const fallback = fallbackData as unknown as Record<string, number[]>

/** Input and output per 1M tokens of a row exactly as the price file carries it. */
function rowRates(key: string): number[] {
  const row = snapshot[key] ?? fallback[key]
  if (!row) throw new Error(`no row ${key}`)
  return [row[0]! * M, row[1]! * M]
}

function speedOfBase(model: string): number[] {
  const tier = /ultrafast/i.test(model) ? 'ultrafast' : 'fast'
  const base = model.replace(/[-.](fast-mode|ultrafast|fast|priority)(?=$|[-.@[])/i, '')
  return rates(base, tier)
}

beforeAll(async () => {
  await loadPricing()
})

afterEach(() => {
  setModelAliases({})
  setPriceOverrides({})
})

// [id, expectation, reference]
//   own     : the row `reference` (as the lookup prices that key), no multiplier, not estimated
//   base*   : the base id priced at the id's speed with the base row's published multiplier, not estimated
//   base~   : the base id `reference` at the base rate, estimated
//   name~   : a model-name word: today's row `reference` (reached by prefix), estimated
//   unpriced: no price
type Kind = 'own' | 'base*' | 'base~' | 'name~' | 'unpriced'
const INVENTORY: [string, Kind, string?][] = [
  ['grok-4.7-fast', 'base~', 'grok-4.7'],
  ['grok-4.7-build-fast', 'base~', 'grok-4.7-build'],
  ['grok-4.7-high-fast', 'base~', 'grok-4.7-high'],
  ['grok-4.6-fast', 'base~', 'grok-4.6'],
  ['grok-4.6-build-fast', 'base~', 'grok-4.6-build'],
  ['grok-4.6-high-fast', 'base~', 'grok-4.6-high'],
  ['cursor-grok-4.6-high-fast', 'base~', 'cursor-grok-4.6-high'],
  ['grok-4-fast', 'own', 'grok-4-fast-reasoning'],
  ['grok-4.1-fast', 'own', 'xai/grok-4.1-fast-reasoning'],
  ['grok-4-1-fast', 'own', 'grok-4-1-fast'],
  ['grok-3-fast', 'own', 'xai/grok-3-fast'],
  ['grok-3-mini-fast', 'own', 'xai/grok-3-mini-fast'],
  ['xai/grok-3-fast', 'own', 'xai/grok-3-fast'],
  ['xai/grok-3-mini-fast', 'own', 'xai/grok-3-mini-fast'],
  ['grok-code-fast-1', 'own', 'grok-code-fast-1'],
  ['grok-code-fast', 'own', 'grok-code-fast'],
  ['GROK-CODE-FAST-1', 'own', 'grok-code-fast-1'],
  ['composer-2.5-fast', 'base~', 'composer-2.5'],
  ['composer-2-fast', 'base~', 'composer-2'],
  ['composer-1.5-fast', 'base~', 'composer-1.5'],
  ['composer-1-fast', 'base~', 'composer-1'],
  ['grok-composer-2.5-fast', 'unpriced'],
  ['gpt-5-fast', 'base*'],
  ['gpt-5.5-fast', 'base*'],
  ['gpt-5.4-fast', 'base*'],
  ['gpt-5.6-fast', 'base*'],
  ['gpt-5.6-sol-fast', 'base*'],
  ['gpt-5.3-codex-fast', 'base*'],
  ['gpt-5.6-codex-fast', 'base*'],
  ['gpt-5.1-codex-fast', 'base~', 'gpt-5.1-codex'],
  ['claude-opus-4-6-fast', 'base~', 'claude-opus-4-6'],
  ['claude-opus-4-7-fast', 'base~', 'claude-opus-4-7'],
  ['claude-opus-4-8-fast', 'base~', 'claude-opus-4-8'],
  ['claude-opus-4.6-fast', 'base~', 'claude-opus-4.6'],
  ['claude-opus-4.8-fast', 'own', 'claude-opus-4.8-fast'],
  ['github_copilot/claude-opus-4.8-fast', 'own', 'github_copilot/claude-opus-4.8-fast'],
  ['claude-4.6-opus-fast-mode', 'base~', 'claude-4.6-opus'],
  ['claude-4-7-opus-xhigh-fast', 'base~', 'claude-4-7-opus-xhigh'],
  ['claude-4-6-sonnet-high-fast', 'base~', 'claude-4-6-sonnet-high'],
  ['claude-sonnet-4-6-fast', 'base~', 'claude-sonnet-4-6'],
  ['claude-opus-5-fast', 'base*'],
  ['claude-opus-5-5-fast', 'own', 'claude-opus-5-5-fast'],
  ['claude-fable-5-2-fast', 'own', 'claude-fable-5-2-fast'],
  ['claude-mythos-5-2-fast', 'own', 'claude-mythos-5-2-fast'],
  ['CLAUDE-OPUS-5-5-FAST', 'own', 'claude-opus-5-5-fast'],
  ['gemini-3.5-flash-fast', 'base*'],
  ['kimi-k3-fast', 'own', 'kimi-k3-fast'],
  ['glm-5.3-fast', 'own', 'glm-5.3-fast'],
  ['deepseek-v4-pro-fast', 'own', 'deepseek-v4-pro-fast'],
  ['mistral-vibe-cli-fast', 'own', 'mistral-vibe-cli-fast'],
  ['kimi-k2p6-fast', 'own', 'kimi-k2p6-fast'],
  ['kimi-k2p7-code-fast', 'own', 'kimi-k2p7-code-fast'],
  ['deepseek-v4.1-flash-fast', 'own', 'deepseek-v4.1-flash-fast'],
  ['glm-fast-latest', 'unpriced'],
  ['fireworks/routers/glm-fast-latest', 'unpriced'],
  ['kimi-k3p1-pro-ultrafast', 'unpriced'],
  ['kimi-for-coding-highspeed', 'own', 'kimi-k2.7-code-highspeed'],
  ['KIMI-FOR-CODING-HIGHSPEED', 'own', 'kimi-k2.7-code-highspeed'],
  ['kimi-k2.7-code-highspeed', 'own', 'kimi-k2.7-code-highspeed'],
  ['MiniMax-M2.7-highspeed', 'own', 'MiniMax-M2.7-highspeed'],
  ['kimi-k3.1-pro-highspeed', 'own', 'kimi-k3.1-pro-highspeed'],
  ['minimax-m2.7-highspeed', 'own', 'MiniMax-M2.7-highspeed'],
  ['MiniMax-M2.7-HighSpeed', 'own', 'MiniMax-M2.7-highspeed'],
  ['MiniMax-M2.5-highspeed', 'own', 'minimax/minimax-m2.5-highspeed'],
  ['gpt-3.5-turbo-0613', 'own', 'openai/gpt-3.5-turbo-0613'],
  ['kimi-k3-highspeed', 'name~', 'kimi-k3'],
  ['glm-5.3-highspeed', 'name~', 'glm-5.3'],
  ['kimi-k2-thinking-turbo', 'name~', 'kimi-k2-thinking'],
  ['kimi-k2-turbo-preview', 'own', 'kimi-k2-turbo-preview'],
  ['glm-5v-turbo', 'own', 'glm-5v-turbo'],
  ['glm-5-turbo', 'name~', 'glm-5'],
  ['gpt-5.5-turbo', 'name~', 'gpt-5.5'],
  ['grok-4.7-turbo', 'name~', 'grok-4.7'],
  ['gpt-6-astra-ultrafast', 'base*'],
  ['gpt-6.2-sol-ultrafast', 'base*'],
  ['gpt-5.5-ultrafast', 'base~', 'gpt-5.5'],
  ['gpt-5.5-priority', 'base*'],
  ['claude-opus-4-8-priority', 'base~', 'claude-opus-4-8'],
  ['GROK-4.7-FAST', 'base~', 'GROK-4.7'],
  ['Grok-4.7-Fast', 'base~', 'Grok-4.7'],
  ['Claude-Opus-4-8-Fast', 'base~', 'Claude-Opus-4-8'],
  ['COMPOSER-2.5-FAST', 'base~', 'COMPOSER-2.5'],
  ['GPT-5.5-FAST', 'base*'],
  ['GPT-5.5-Fast', 'base*'],
  ['Gemini-3.5-Flash-Fast', 'base*'],
  ['GPT-5-FAST', 'base*'],
  ['Kimi-K3-Fast', 'own', 'kimi-k3-fast'],
]

describe('speed ids: inventory', () => {
  it.each(INVENTORY)('%s resolves as %s', (id, kind, ref) => {
    if (kind === 'unpriced') {
      expect(getModelCosts(id)).toBeNull()
      expect(speedPriceIsEstimated(id, 'standard')).toBe(false)
      return
    }
    if (kind === 'own') {
      expectSame(rates(id), rates(ref!), id)
      expectSame(rates(id, 'fast'), rates(id), `${id} own row takes no second multiplier`)
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(false)
    } else if (kind === 'base*') {
      const expected = speedOfBase(id)
      expectSame(rates(id), expected, id)
      expect(expected[0]).toBeGreaterThan(rates(id.replace(/[-.](ultrafast|fast|priority)$/i, ''))[0]!)
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(false)
    } else if (kind === 'base~') {
      expectSame(rates(id), rates(ref!), id)
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(true)
    } else {
      expectSame(rates(id).slice(0, 2), rowRates(ref!), id)
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(true)
    }
  })

  it('a flat-rate SKU with a speed word stays flat-rate and unpriced', () => {
    expect(isFlatRateModel('grok-composer-2.5-fast')).toBe(true)
    expect(getModelCosts('grok-composer-2.5-fast')).toBeNull()
  })
})

const cases = (id: string) => [id.toLowerCase(), id.toUpperCase(), id.replace(/(^|[-./])([a-z])/g, (_, a, b) => a + b.toUpperCase())]
const decorations: [string, (id: string) => string][] = [
  ['plain', id => id],
  ['router prefix', id => `cliproxy/${id}`],
  ['dated', id => `${id}-20260416`],
  ['bracket tag', id => `${id}[1m]`],
  ['region', id => `${id}@us-east-1`],
]

describe('speed ids: generated family', () => {
  const withMultiplier = [['gpt-5.5', 'fast'], ['claude-opus-5', 'fast'], ['gemini-3.5-flash', 'fast'], ['gpt-6-astra', 'ultrafast']] as const
  const words = { fast: ['fast', 'fast-mode', 'priority'], ultrafast: ['ultrafast'] }

  for (const [base, tier] of withMultiplier) {
    for (const word of words[tier]) {
      for (const variant of cases(`${base}-${word}`)) {
        for (const [label, decorate] of decorations) {
          it(`${decorate(variant)} (${label}) bills the base at its ${tier} multiplier`, () => {
            const id = decorate(variant)
            const baseId = decorate(variant.slice(0, base.length))
            expectSame(rates(id), rates(baseId, tier), id)
            expect(rates(id)[0]).toBeGreaterThan(rates(baseId)[0]!)
            expect(speedPriceIsEstimated(id, 'standard')).toBe(false)
          })
        }
      }
    }
  }

  for (const base of ['grok-4.7', 'claude-opus-4-8', 'composer-2.5']) {
    for (const word of ['fast', 'fast-mode', 'priority', 'ultrafast']) {
      for (const variant of cases(`${base}-${word}`)) {
        for (const [label, decorate] of decorations) {
          it(`${decorate(variant)} (${label}) bills the base rate, marked estimated`, () => {
            const id = decorate(variant)
            expectSame(rates(id), rates(decorate(variant.slice(0, base.length))), id)
            expect(speedPriceIsEstimated(id, 'standard')).toBe(true)
          })
        }
      }
    }
  }

  for (const own of ['claude-opus-5-5-fast', 'claude-opus-4.8-fast', 'kimi-k3-fast']) {
    for (const variant of cases(own)) {
      for (const [label, decorate] of decorations) {
        it(`${decorate(variant)} (${label}) takes its own row`, () => {
          const id = decorate(variant)
          expectSame(rates(id), rates(own), id)
          expect(speedPriceIsEstimated(id, 'standard')).toBe(false)
        })
      }
    }
  }

  it('reads the word in the middle and before a dated tail', () => {
    expectSame(rates('grok-4.7-fast-high'), rates('grok-4.7-high'), 'grok-4.7-fast-high')
    expect(speedPriceIsEstimated('grok-4.7-fast-high', 'standard')).toBe(true)
    expectSame(rates('gpt-5.5-fast-2026-04-23'), rates('gpt-5.5-2026-04-23', 'fast'), 'gpt-5.5-fast-2026-04-23')
  })

  it('reads the word under a provider path and after a variant tail is stripped', () => {
    expectSame(rates('openrouter/openai/gpt-5.5-fast'), rates('openrouter/openai/gpt-5.5', 'fast'), 'openrouter')
  })

  it('a colon tail is stripped, so the id prices as the id without it', () => {
    expectSame(rates('grok-4.7-fast:thinking'), rates('grok-4.7-fast'), 'colon tail')
    expect(speedPriceIsEstimated('grok-4.7-fast:thinking', 'standard')).toBe(true)
  })

  it('does not read a word joined by a colon, in a bracket tag, or as the first segment', () => {
    expect(speedPriceIsEstimated('gpt-5.5:fast', 'standard')).toBe(false)
    expectSame(rates('gpt-5.5[fast]'), rates('gpt-5.5'), 'bracket')
    expect(speedPriceIsEstimated('gpt-5.5[fast]', 'standard')).toBe(false)
  })
})

describe('speed ids: model-name words never multiplied', () => {
  for (const word of ['turbo', 'highspeed', 'instant', 'lightning']) {
    it(`gpt-5.5-${word} keeps the base row it reaches by prefix, unmultiplied and marked`, () => {
      expectSame(rates(`gpt-5.5-${word}`), rates('gpt-5.5'), word)
      expectSame(rates(`gpt-5.5-${word}`, 'standard'), rates(`gpt-5.5-${word}`), word)
      expect(speedPriceIsEstimated(`gpt-5.5-${word}`, 'standard')).toBe(true)
    })
    it(`GPT-5.5-${word.toUpperCase()} has no row of its own and stays unpriced, as today`, () => {
      expect(getModelCosts(`GPT-5.5-${word.toUpperCase()}`)).toBeNull()
    })
  }

  it.each(['gpt-4-turbo', 'qwen-turbo', 'llama-3.1-8b-instant', 'grok-code-fast-1', 'deepseek-v4.1-flash-fast', 'glm-5.3-fast'])(
    '%s keeps its own row unmarked',
    (id) => {
      const costs = getModelCosts(id)!
      expect(costs).not.toBeNull()
      expect(rates(id)[0]).toBeCloseTo(costs.inputCostPerToken * M, 9)
      expect(speedPriceIsEstimated(id, 'standard')).toBe(false)
    },
  )

  it('own rows cheaper than the base stay cheaper', () => {
    expect(rates('deepseek-v4.1-flash-fast')[0]).toBeLessThan(rates('deepseek-v4.1-flash')[0]!)
    expect(rates('glm-5.3-fast')[1]).toBeLessThanOrEqual(rates('glm-5.3')[1]!)
  })
})

describe('speed ids: one multiplier per call', () => {
  it('id word and per-call speed in all four combinations', () => {
    const base = rates('gpt-5.5')
    const fast = rates('gpt-5.5', 'fast')
    expect(fast[0]).toBeGreaterThan(base[0]!)
    expectSame(rates('gpt-5.5', 'standard'), base, 'no word, standard')
    expectSame(rates('gpt-5.5', 'fast'), fast, 'no word, fast')
    expectSame(rates('gpt-5.5-fast', 'standard'), fast, 'word, standard')
    expectSame(rates('gpt-5.5-fast', 'fast'), fast, 'word, fast')
  })

  it('the higher tier wins between id and call', () => {
    expectSame(rates('gpt-6-astra-ultrafast', 'fast'), rates('gpt-6-astra', 'ultrafast'), 'ultrafast id, fast call')
    expectSame(rates('gpt-6-astra-fast', 'ultrafast'), rates('gpt-6-astra', 'ultrafast'), 'fast id, ultrafast call')
  })

  it('an own fast row with a fast call bills the own row once', () => {
    expectSame(rates('claude-opus-5-5-fast', 'fast'), rates('claude-opus-5-5-fast'), 'own row')
    expect(speedPriceIsEstimated('claude-opus-5-5-fast', 'fast')).toBe(false)
  })

  it('a flex call on a fast id takes the flex rates and the id multiplier', () => {
    const costs = getModelCosts('gpt-5.5')!
    expect(costs.flex).toBeDefined()
    const flex = rates('gpt-5.5', 'flex')
    expectSame(rates('gpt-5.5-fast', 'flex'), flex.map(v => v * costs.fastMultiplier), 'fast id, flex call')
  })

  it('above the long-context threshold a fast id prices as its base at that speed', () => {
    const at = (model: string, speed: Speed) => calculateCost(model, 300_000, 1_000, 0, 0, 0, speed, 0, 'codex')
    expect(at('gpt-5.5-fast', 'standard')).toBeCloseTo(at('gpt-5.5', 'fast'), 9)
    expect(at('gpt-5.6-fast', 'standard')).toBeCloseTo(at('gpt-5.6', 'fast'), 9)
    const grok = (model: string) => calculateCost(model, 250_000, 1_000, 0, 0, 0)
    expect(grok('grok-4.6-fast')).toBeCloseTo(grok('grok-4.6'), 9)
  })
})

describe('speed ids: the estimated mark', () => {
  it('a per-call fast on a row without a fast multiplier is estimated at the base rate', () => {
    expect(getModelCosts('claude-opus-4-6')!.fastMultiplier).toBe(1)
    expectSame(rates('claude-opus-4-6', 'fast'), rates('claude-opus-4-6'), 'claude-opus-4-6 fast')
    expect(speedPriceIsEstimated('claude-opus-4-6', 'fast')).toBe(true)
    expect(speedPriceIsEstimated('claude-opus-4-6', 'standard')).toBe(false)
  })

  it('a per-call fast or ultrafast on a row that publishes it is not estimated', () => {
    expect(speedPriceIsEstimated('gpt-5.5', 'fast')).toBe(false)
    expect(speedPriceIsEstimated('gpt-6-astra', 'ultrafast')).toBe(false)
    expect(speedPriceIsEstimated('gpt-5.5', 'ultrafast')).toBe(true)
    expect(speedPriceIsEstimated('gpt-5.5', 'flex')).toBe(false)
  })

  it('an unpriced id is never marked estimated', () => {
    expect(speedPriceIsEstimated('nosuchmodel-fast', 'fast')).toBe(false)
    expect(speedPriceIsEstimated('nosuchmodel', 'fast')).toBe(false)
  })

  function call(model: string, provider: string, speed: CachedCall['speed']): CachedCall {
    return {
      provider, model, speed,
      usage: { inputTokens: 1000, outputTokens: 1000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
      timestamp: '2026-12-01T10:00:00Z', tools: [], bashCommands: [], skills: [], subagentTypes: [], deduplicationKey: `${provider}:${model}:${speed}`,
    }
  }

  it('surfaces on served calls: speed ids, Claude fast mode and Codex priority', () => {
    expect(cachedCallToApiCall(call('grok-4.7-fast', 'cursor', 'standard')).costBasis).toBe('estimated')
    expect(cachedCallToApiCall(call('claude-opus-4-6', 'claude', 'fast')).costBasis).toBe('estimated')
    expect(cachedCallToApiCall(call('gpt-5.1-codex', 'codex', 'fast')).costBasis).toBe('estimated')
    expect(cachedCallToApiCall(call('gpt-5.5-fast', 'cursor', 'standard')).costBasis).toBe('calculated')
    expect(cachedCallToApiCall(call('gpt-5.5', 'codex', 'fast')).costBasis).toBe('calculated')
    expect(cachedCallToApiCall(call('claude-opus-5-5-fast', 'claude', 'fast')).costBasis).toBe('calculated')
    expect(cachedCallToApiCall(call('nosuchmodel-fast', 'cursor', 'standard')).costBasis).toBe('unpriced')
  })
})

describe('speed ids: the six speed aliases', () => {
  // Each points a speed id at its base row for its name; the rule prices it from
  // that base, so each keeps its target's rates in every tier.
  const REMOVED: [string, string][] = [
    ['gpt-5-fast', 'gpt-5'],
    ['grok-4.6-high-fast', 'grok-4.6'],
    ['cursor-grok-4.6-high-fast', 'grok-4.6'],
    ['claude-4.6-opus-fast-mode', 'claude-opus-4-6'],
    ['claude-4-7-opus-xhigh-fast', 'claude-opus-4-7'],
    ['claude-4-6-sonnet-high-fast', 'claude-sonnet-4-6'],
  ]

  it.each(REMOVED)('%s keeps %s in every tier, plus at most its published multiplier', (id, target) => {
    expect(resolveCanonicalModelId(id)).toBe(target)
    const published = getModelCosts(target)!.fastMultiplier
    for (const prompt of [0, 250_000, 300_000]) {
      for (const provider of [undefined, 'claude', 'codex']) {
        const cost = (model: string, speed: Speed) => calculateCost(model, 1_000, 1_000, 1_000, 1_000, 0, speed, 0, provider, false, prompt)
        expect(cost(id, 'standard'), `${id} at ${prompt} ${provider}`).toBeCloseTo(cost(target, published === 1 ? 'standard' : 'fast'), 9)
      }
    }
    expect(speedPriceIsEstimated(id, 'standard')).toBe(published === 1)
  })
})

describe('speed ids: precedence and fail-closed edges', () => {
  it('a user exact override for a speed id wins and is not multiplied or marked', () => {
    setPriceOverrides({ 'gpt-5.5-fast': { input: 1, output: 2 } })
    expectSame(rates('gpt-5.5-fast').slice(0, 2), [1, 2], 'override')
    expect(speedPriceIsEstimated('gpt-5.5-fast', 'standard')).toBe(false)
  })

  it('a user prefix override for the base wins over the derived price', () => {
    setPriceOverrides({ 'gpt-5.5': { input: 1, output: 2 } })
    expectSame(rates('gpt-5.5-fast').slice(0, 2), [1, 2], 'prefix override')
    expect(speedPriceIsEstimated('gpt-5.5-fast', 'standard')).toBe(false)
  })

  it('a user alias for a speed id wins over the derived price', () => {
    setModelAliases({ 'gpt-5.5-fast': 'gpt-5.5' })
    expectSame(rates('gpt-5.5-fast'), rates('gpt-5.5'), 'user alias')
  })

  it('unknown and unlisted ids stay unpriced; local tags stay local', () => {
    expect(getModelCosts('claude-opus-4-9-fast')).toBeNull()
    expect(getModelCosts('nosuchmodel-fast')).toBeNull()
    const local = getModelCosts('ollama/qwen3-fast')
    expect(local === null || (local.inputCostPerToken === 0 && local.outputCostPerToken === 0)).toBe(true)
  })
})

describe('speed ids: nothing goes down except to a row of its own', () => {
  const lowerSnapshot = new Map(Object.keys(snapshot).map(k => [k.toLowerCase(), k]))
  const MAKERS = ['xai', 'mistral', 'cohere', 'anthropic', 'openai', 'gemini', 'deepseek', 'moonshot', 'zai', 'minimax', 'ai21', 'perplexity', 'dashscope', 'meta_llama', 'xiaomi_mimo']

  /** The id's own snapshot row: the same name in any letter case, without a router prefix or tags, or under its maker's prefix. */
  function ownSnapshotRow(id: string): string | undefined {
    const full = id.replace(/^cliproxy\//, '').replace(/@.*$/, '').replace(/-\d{8}$/, '').replace(/\[[^\]]*\]$/, '').toLowerCase()
    const bare = full.includes('/') ? full.slice(full.indexOf('/') + 1) : full
    return lowerSnapshot.get(full) ?? lowerSnapshot.get(bare) ?? MAKERS.map(m => lowerSnapshot.get(`${m}/${bare}`)).find(Boolean)
  }

  // Every id whose rates fell against main in the sweep of all snapshot and
  // fallback keys and their re-cased, tagged and routed forms.
  const WENT_DOWN = [
    'deepinfra/qwen/qwen3-coder-480b-a35b-instruct-turbo', 'deepinfra/sao10k/l3-8b-lunaris-v1-turbo',
    'Deepseek-Ai/DeepSeek-R1-0528-Turbo', 'deepseek-ai/DeepSeek-R1-0528-Turbo[1m]', 'Deepseek-Ai/DeepSeek-R1-Turbo', 'deepseek-ai/DeepSeek-R1-Turbo[1m]',
    'deepinfra/meta-llama/llama-3.3-70b-instruct-turbo', 'Meta-Llama/Llama-3.3-70B-Instruct-Turbo', 'meta-llama/Llama-3.3-70B-Instruct-Turbo[1m]',
    'Meta-Llama/Meta-Llama-3.1-70B-Instruct-Turbo', 'meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo[1m]',
    'Meta-Llama/Meta-Llama-3-70B-Instruct-Turbo', 'meta-llama/Meta-Llama-3-70B-Instruct-Turbo[1m]',
    'XAI/GROK-3-MINI-FAST', 'Xai/Grok-3-Mini-Fast', 'GROK-3-MINI-FAST', 'Grok-3-Mini-Fast',
    'deepinfra/google/gemma-4-31b-it-turbo', 'google/gemma-4-31B-it-turbo[1m]', 'Z-AI/GLM-5.3-FLASH-INSTANT', 'qwen/qwen3.8-27b-instant[1m]',
  ]

  it.each(WENT_DOWN)('%s went down only by reaching its own snapshot row', (id) => {
    const own = ownSnapshotRow(id)
    expect(own, id).toBeDefined()
    expectSame(rates(id), rates(own!), id)
    expect(speedPriceIsEstimated(id, 'standard')).toBe(false)
  })

  it('grok-4-fast goes down only by its alias to its own row', () => {
    for (const id of ['grok-4-fast', 'cliproxy/grok-4-fast', 'grok-4-fast[1m]', 'grok-4-fast-20260416']) {
      expectSame(rates(id), rates('grok-4-fast-reasoning'), id)
    }
  })

  it('a speed id priced from its base never bills below the base', () => {
    const ids = [...Object.keys(snapshot), ...Object.keys(fallback)]
      .filter(k => /[-.](fast-mode|ultrafast|fast|priority)(?=$|[-.@[])/i.test(k.slice(k.lastIndexOf('/') + 1)))
      .flatMap(k => [k, k.toUpperCase(), `cliproxy/${k}`, `${k}[1m]`])
    expect(ids.length).toBeGreaterThan(500)
    for (const id of ids) {
      const base = id.replace(/[-.](fast-mode|ultrafast|fast|priority)(?=$|[-.@[])/i, '')
      if (!getModelCosts(id) || !getModelCosts(base) || ownSnapshotRow(id)) continue
      const [now, floor] = [rates(id), rates(base)]
      expect(now.every((v, i) => v >= floor[i]! * (1 - 1e-9)), id).toBe(true)
    }
  })
})

describe('speed ids: round 2 rulings', () => {
  it('a derived id costs its base id as that plain id resolves, alias and provider prefix included (ruling 20)', () => {
    expectSame(rates('grok-build-fast'), rates('grok-build'), 'grok-build-fast')
    expect(speedPriceIsEstimated('grok-build-fast', 'standard')).toBe(true)
    expectSame(rates('azure/gpt-5.6-ultrafast'), rates('azure/gpt-5.6', 'ultrafast'), 'azure/gpt-5.6-ultrafast')
    expectSame(rates('mimo-v2.5-fast'), rates('mimo-v2.5', 'fast'), 'mimo-v2.5-fast')
  })

  it('a tier word counts when a model-name word is also present (ruling 21)', () => {
    for (const id of ['gpt-4-turbo-priority', 'gpt-4-turbo-fast', 'azure/gpt-4-turbo-fast']) {
      expectSame(rates(id), rates(id.replace(/-(priority|fast)$/, ''), 'fast'), id)
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(getModelCosts(id.replace(/-(priority|fast)$/, ''))!.fastMultiplier === 1)
    }
    const nemotron = 'nemotron-lightning-3p5-30b-a3b'
    expectSame(rates(`${nemotron}-fast`), rates(nemotron, 'fast'), nemotron)
    expect(speedPriceIsEstimated(`${nemotron}-fast`, 'standard')).toBe(getModelCosts(nemotron)!.fastMultiplier === 1)
  })

  it('a :tag or @ suffix is stripped before the word is read (ruling 22)', () => {
    expectSame(rates('gpt-5.5-fast:thinking'), rates('gpt-5.5-fast'), 'gpt-5.5-fast:thinking')
    expectSame(rates('claude-opus-5-5-fast:thinking'), rates('claude-opus-5-5-fast'), 'own row with a tag')
    expectSame(rates('claude-opus-4-8-fast@20260101'), rates('claude-opus-4-8'), '@ after the word')
    expect(speedPriceIsEstimated('claude-opus-4-8-fast@20260101', 'standard')).toBe(true)
    expectSame(rates('claude-fable-5-2@default-fast'), rates('claude-fable-5-2@default'), 'word inside the @ suffix')
    expect(speedPriceIsEstimated('claude-fable-5-2@default-fast', 'standard')).toBe(false)
    expectSame(rates('VERTEX_AI/MISTRAL-MEDIUM-3@001-TURBO'), rates('VERTEX_AI/MISTRAL-MEDIUM-3@001'), 'name word inside the @ suffix')
  })

  it('the six speed aliases keep their names and grouping while the rule sets the price (ruling 23)', () => {
    const NAMES: [string, string, string][] = [
      ['gpt-5-fast', 'GPT-5', 'gpt-5'],
      ['grok-4.6-high-fast', 'Grok 4.6 (high, fast)', 'grok-4.6'],
      ['cursor-grok-4.6-high-fast', 'grok-4.6', 'grok-4.6'],
      ['claude-4.6-opus-fast-mode', 'Opus 4.6', 'claude-opus-4-6'],
      ['claude-4-7-opus-xhigh-fast', 'Opus 4.7', 'claude-opus-4-7'],
      ['claude-4-6-sonnet-high-fast', 'Sonnet 4.6', 'claude-sonnet-4-6'],
    ]
    for (const [id, short, canonical] of NAMES) {
      expect(getShortModelName(id), id).toBe(short)
      expect(resolveCanonicalModelId(id), id).toBe(canonical)
    }
    expectSame(rates('gpt-5-fast'), rates('gpt-5', 'fast'), 'gpt-5-fast')
    expectSame(rates('claude-4.6-opus-fast-mode'), rates('claude-opus-4-6'), 'claude-4.6-opus-fast-mode')
    expect(speedPriceIsEstimated('claude-4.6-opus-fast-mode', 'standard')).toBe(true)
  })

  it('the resolution memo clears when aliases are set (ruling 26)', () => {
    rates('gpt-5.5-fast')
    setModelAliases({ 'gpt-5.5-fast': 'gpt-4o' })
    expectSame(rates('gpt-5.5-fast'), rates('gpt-4o'), 'aliased after a lookup')
  })
})

describe('speed ids: a priced :tag is not decoration', () => {
  it('an id with a :tag other than :thinking or :cloud keeps its figure, word or not', () => {
    for (const id of ['gpt-4-turbo:batch', 'morph-v3-fast:batch', 'gpt-5.5-fast:batch']) {
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(false)
    }
    expectSame(rates('gpt-5.5-fast:batch'), rates('gpt-5.5'), 'no word read past a priced tag')
  })
})

describe('speed ids: a :thinking or :cloud tag never changes the price (ruling 27)', () => {
  it('the review cases cost exactly their untagged form', () => {
    for (const id of ['claude-opus-4-8-fast', 'claude-opus-5-5-priority', 'claude-fable-5-2-priority', 'gpt-4o-mini-transcribe-fast', 'anthropic.claude-opus-5-5-fast']) {
      for (const tag of [':thinking', ':cloud']) {
        expectSame(rates(id + tag), rates(id), id + tag)
        expect(speedPriceIsEstimated(id + tag, 'standard'), id + tag).toBe(speedPriceIsEstimated(id, 'standard'))
      }
    }
  })

  it('every tier form of every price key costs its untagged form', () => {
    const keys = [...new Set([...Object.keys(snapshot), ...Object.keys(fallback)])].filter(k => !k.includes(':'))
    let checked = 0
    for (const key of keys) {
      for (const word of ['fast', 'priority', 'ultrafast']) {
        const id = `${key}-${word}`
        const plain = rates(id)
        for (const tag of [':thinking', ':cloud']) {
          const tagged = rates(id + tag)
          if (!plain.every((v, i) => Math.abs(v - tagged[i]!) <= 1e-9 * Math.max(1, Math.abs(v)))) expect(tagged, id + tag).toEqual(plain)
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(50_000)
  }, 180_000)
})

describe('speed ids: grok fast models keep the name main shows (ruling 28)', () => {
  it.each([
    ['grok-4-fast', 'grok-4-fast'], ['grok-4.1-fast', 'grok-4.1-fast'], ['GROK-4-FAST', 'GROK-4-FAST'],
    ['azure_ai/grok-4-fast', 'grok-4-fast'], ['grok-4-fast-20260416', 'grok-4-fast'],
  ])('%s is shown as %s and priced from its real row', (id, name) => {
    expect(getShortModelName(id)).toBe(name)
    expect(resolveCanonicalModelId(id)).toBe(name)
    expectSame(rates(id), rates(/4\.1/.test(id) ? 'xai/grok-4.1-fast-reasoning' : 'grok-4-fast-reasoning'), id)
  })
})
